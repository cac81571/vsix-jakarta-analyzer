package com.example.dao;

import com.example.entity.Customer;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.inject.Inject;
import java.util.List;
import org.apache.ibatis.session.SqlSession;

/** クラス型 DAO (SqlSession 直接利用) */
@ApplicationScoped
public class CustomerDao {

    private static final String NAMESPACE = "com.example.dao.CustomerDao";

    @Inject
    private SqlSession sqlSession;

    public List<Customer> findAll() {
        return sqlSession.selectList(NAMESPACE + ".findAll");
    }

    public Customer findById(Long id) {
        return sqlSession.selectOne("com.example.dao.CustomerDao.findById", id);
    }
}
