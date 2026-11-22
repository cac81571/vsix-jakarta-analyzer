package com.example.dao;

import com.example.entity.Order;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface OrderMapper {
    List<Order> selectAll();

    List<Order> selectByCustomer(@Param("customerId") Long customerId);

    int insertOrder(Order order);

    int insertHistory(@Param("orderId") Long orderId, @Param("action") String action);

    int deleteDetails(Long orderId);

    int deleteOrder(Long id);
}
